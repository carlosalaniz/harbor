#!/usr/bin/env bash
# Harbor one-line installer for Ubuntu 24.04/26.04 / Debian 12+ on x86-64.
#
#   curl -fsSL https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh | sudo bash
#
# What it does (each step is printed): checks the machine, installs Docker if needed, downloads the newest
# Harbor release from GitHub and verifies its signature and checksum, names the machine `harbor` (so it answers as
# http://harbor.local on your network through mDNS), installs Harbor, and prints the setup code for the
# browser wizard where you create your account. Nothing is asked on the terminal.
#
# Options (environment variables):
#   HARBOR_VERSION=0.8.0     install a specific release instead of the newest
#   HARBOR_HOSTNAME=harbor   mDNS name (default harbor -> http://harbor.local); empty keeps the current hostname.
#                            Running the installer again keeps the machine's name unless you set this
#   HARBOR_LAN=auto|on|off   LAN mode, on the first install only (default auto: on when the machine is clearly on a
#                            home network behind a router; off on a cloud server and whenever Harbor is not sure)
#   HARBOR_LAN_PORT=8080     LAN mode on another port than 80, when another program keeps port 80 (first install only)
#   HARBOR_TOOLS=1           also set up Cockpit and Portainer
#   HARBOR_FORCE=1           allow a Debian/Ubuntu DERIVATIVE (Linux Mint, Pop!_OS, Raspberry Pi OS, ...):
#                            not a tested configuration; you keep the pieces. Also allows a container (LXC, WSL)
#   HARBOR_REPO=owner/name   GitHub repository (default carlosalaniz/harbor)
#   HARBOR_ARCHIVE=/path/harbor-X.Y.Z-linux-x64.tar.gz   install from a local archive (with SHA256SUMS and
#                            SHA256SUMS.sig next to it) instead of GitHub
#   HARBOR_ALLOW_UNSIGNED=1  accept a release without SHA256SUMS.sig: only together with an explicit
#                            HARBOR_VERSION older than 0.32.0 (the first signed release), downloaded from GitHub.
#                            A signature that does not verify is always refused. (An archive you built yourself
#                            has no signature: extract it and run `sudo ./bin/harbor bootstrap --yes` instead.)
#
# Signature (decision 168): SHA256SUMS.sig is the Ed25519 signature of SHA256SUMS by Harbor's release key; the
# public halves are below. The installer verifies it with openssl BEFORE it trusts the checksum, and stops otherwise.
set -euo pipefail

REPO="${HARBOR_REPO:-carlosalaniz/harbor}"
WANT_HOSTNAME="${HARBOR_HOSTNAME-harbor}"
LAN="${HARBOR_LAN:-auto}"
WORK=/root/harbor-install
FIRST_SIGNED=0.32.0

# Harbor's release public keys, one PEM block each, in the order of src/release-keys.ts (harbor-2026-10). A
# signature counts when any of them verifies it, so a rotation adds the next key here first. Keep the two equal
# (tests/unit/signing.test.ts checks it).
HARBOR_RELEASE_KEYS='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAm1Nz4bx1UpDvo+pvgAweZveNPi8c9dH2ze/kPaLPtXA=
-----END PUBLIC KEY-----'

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# verify_sig <sums-file> <base64-sig-file> <work-dir>: 0 when one of the release keys signed the exact bytes of
# <sums-file>.
verify_sig() {
  rm -f "$3"/harbor-release-key-*.pem
  printf '%s\n' "$HARBOR_RELEASE_KEYS" | awk -v dir="$3" '/-----BEGIN PUBLIC KEY-----/ { n++ } n { print > (dir "/harbor-release-key-" n ".pem") }'
  openssl base64 -d -A -in "$2" -out "$3/SHA256SUMS.sig.bin" 2>/dev/null || return 1
  [ "$(wc -c < "$3/SHA256SUMS.sig.bin" | tr -d ' ')" = "64" ] || return 1
  for key in "$3"/harbor-release-key-*.pem; do
    [ -f "$key" ] || continue
    if openssl pkeyutl -verify -pubin -inkey "$key" -rawin -in "$1" -sigfile "$3/SHA256SUMS.sig.bin" >/dev/null 2>&1; then return 0; fi
  done
  return 1
}

# fetch_sig <url> <out>: download SHA256SUMS.sig. A 404 (a release from before 0.32.0) leaves no file; any other
# failure stops the install (fail closed: a network error must not look like "unsigned").
fetch_sig() {
  rm -f "$2"
  sig_http=$(curl -sSL --max-time 30 -o "$2" -w '%{http_code}' "$1") || true
  case "$sig_http" in
    200) ;;
    404) rm -f "$2" ;;
    *)   rm -f "$2"; die "could not download SHA256SUMS.sig of Harbor $VERSION (HTTP ${sig_http:-000}); nothing was installed. Run the same command again in a few minutes" ;;
  esac
}

# check_release_sig <dir>: decide on <dir>/SHA256SUMS before its checksum is trusted. Sets SIGNED, or stops.
#   signed + verifies                                              -> "signature OK"
#   signed + does not verify                                       -> stop, always
#   unsigned + HARBOR_ALLOW_UNSIGNED=1 + explicit older HARBOR_VERSION (GitHub download) -> loud warning, go on
#   unsigned otherwise                                             -> stop
check_release_sig() {
  if [ -f "$1/SHA256SUMS.sig" ]; then
    verify_sig "$1/SHA256SUMS" "$1/SHA256SUMS.sig" "$1" || die "SHA256SUMS of Harbor $VERSION does not match its signature (SHA256SUMS.sig): the files were changed, or signed by a key Harbor does not trust. Nothing was installed."
    SIGNED="signature OK"
  elif [ -n "${HARBOR_ARCHIVE:-}" ]; then
    die "$HARBOR_ARCHIVE has no SHA256SUMS.sig next to it; refusing an unsigned archive. For an archive you built yourself, extract it and run: sudo ./harbor-$VERSION-linux-x64/bin/harbor bootstrap --yes"
  elif [ "${HARBOR_ALLOW_UNSIGNED:-0}" = "1" ] && [ -n "${HARBOR_VERSION:-}" ] && version_lt "$VERSION" "$FIRST_SIGNED"; then
    warn "##############################################################################"
    warn "HARBOR_ALLOW_UNSIGNED=1: Harbor $VERSION has NO signature (SHA256SUMS.sig)."
    warn "Nothing proves this archive is an official Harbor release. Installing it anyway."
    warn "##############################################################################"
    SIGNED="UNSIGNED (HARBOR_ALLOW_UNSIGNED=1)"
  elif version_lt "$VERSION" "$FIRST_SIGNED" && [ -n "${HARBOR_VERSION:-}" ]; then
    die "Harbor $VERSION is older than $FIRST_SIGNED, the first signed release. To install it anyway, on purpose: HARBOR_VERSION=$VERSION HARBOR_ALLOW_UNSIGNED=1"
  elif version_lt "$VERSION" "$FIRST_SIGNED"; then
    die "the newest Harbor release ($VERSION) is older than $FIRST_SIGNED, the first signed release, and has no signature. If Harbor $FIRST_SIGNED is being published right now, try again in a few minutes. Nothing was installed."
  else
    die "Harbor $VERSION has no SHA256SUMS.sig; refusing an unsigned release. Nothing was installed."
  fi
}

# version_lt A B: 0 when release version A is older than B (x.y.z, numeric per part)
version_lt() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -1)" = "$1" ]
}

# lan_flags <auto|on|off> <config-file> <harbor-cli>: the LAN flags for bootstrap. Bootstrap decides what "auto"
# means on this machine (src/bootstrap/lan-detect.ts). A machine that already has Harbor keeps its LAN mode.
lan_flags() {
  if [ -e "$2" ]; then
    [ -z "${HARBOR_LAN_PORT:-}" ] || warn "Harbor is already installed, so HARBOR_LAN_PORT changes nothing."
    case "$1" in
      on)  warn "Harbor is already installed, so HARBOR_LAN changes nothing. To turn LAN mode on: sudo /opt/harbor/bin/harbor bootstrap --yes --lan --lan-force" ;;
      off) warn "Harbor is already installed, so HARBOR_LAN changes nothing. To turn LAN mode off: change \"enabled\" to false under \"lan\" in $2, then run: sudo systemctl restart harbor" ;;
    esac
    return 0
  fi
  case "$1" in
    on)  echo "--lan --lan-force${HARBOR_LAN_PORT:+ --lan-port $HARBOR_LAN_PORT}" ;;
    off) ;;
    *)
      lan_help=$("$3" bootstrap --help 2>/dev/null </dev/null) || lan_help=""
      case "$lan_help" in
        *--lan-auto*) echo "--lan-auto${HARBOR_LAN_PORT:+ --lan-port $HARBOR_LAN_PORT}" ;;
        *) warn "this Harbor release cannot check if LAN mode is safe here, so it stays off. On a home network, turn it on afterwards: sudo /opt/harbor/bin/harbor bootstrap --yes --lan --lan-force" ;;
      esac
      ;;
  esac
}

# host_flags <wanted-name> <current-name> <config-file> <state-file>: name the machine on the first install only. A
# machine that already has Harbor keeps its name, unless HARBOR_HOSTNAME asks for one on this run.
host_flags() {
  if [ -z "${HARBOR_HOSTNAME+set}" ] && { [ -e "$3" ] || [ -e "$4" ]; }; then return 0; fi
  if [ -n "$1" ] && [ "$1" != "$2" ]; then echo "--hostname $1"; fi
}

AGAIN="Nothing was installed. Check the internet connection of this machine, then run the same command again."

# fetch <url> <out> <what> [curl options]: a download that stops says what to do next.
fetch() {
  fetch_url=$1; fetch_out=$2; fetch_what=$3; shift 3
  fetch_code=0
  curl -fSL --retry 3 --connect-timeout 20 "$@" -o "$fetch_out" "$fetch_url" || fetch_code=$?
  case "$fetch_code" in
    0)  ;;
    22) die "GitHub did not give $fetch_what. If you set HARBOR_VERSION, check that this version exists: https://github.com/$REPO/releases. If not, wait a few minutes and run the same command again. Nothing was installed." ;;
    23) die "could not save $fetch_what: is the disk full? Nothing was installed." ;;
    *)  die "the download of $fetch_what stopped (curl error $fetch_code). $AGAIN" ;;
  esac
}

# github_releases <out>: the newest releases as JSON.
github_releases() {
  gh_http=$(curl -sSL --connect-timeout 20 --max-time 60 -o "$1" -w '%{http_code}' "https://api.github.com/repos/$REPO/releases?per_page=10") || gh_http=000
  case "$gh_http" in
    200)     ;;
    000)     die "cannot reach GitHub (api.github.com). $AGAIN" ;;
    403|429) die "GitHub answered, but it limits how many requests your network can make in an hour, and that limit is reached. Nothing was installed. Wait an hour and run the same command again. Or do not wait: pick a version on https://github.com/$REPO/releases and run: curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | sudo HARBOR_VERSION=x.y.z bash" ;;
    404)     die "$REPO was not found on GitHub (or it is not public). Nothing was installed." ;;
    *)       die "GitHub has a problem right now (HTTP $gh_http). Nothing was installed. Wait a few minutes, then run the same command again." ;;
  esac
}

# newest_version <releases.json>: the highest vX.Y.Z tag, or nothing
newest_version() {
  { grep -o '"tag_name": *"v[0-9][0-9.]*"' "$1" || true; } | { grep -o 'v[0-9][0-9.]*' || true; } | sed 's/^v//' | sort -t. -k1,1n -k2,2n -k3,3n | tail -1
}

# schema_of <release-dir>: the database version that release reads (empty when it cannot be told)
schema_of() { sed -n 's/^export const SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' "$1/dist/state/db.js" 2>/dev/null || true; }

# refuse_schema_downgrade <new-release-dir> <installed-release-dir>: an older Harbor cannot open the data of a newer one.
# Checked here because an older release does not check it itself; nothing has been replaced yet.
refuse_schema_downgrade() {
  new_schema=$(schema_of "$1"); have_schema=$(schema_of "$2")
  if [ -n "$new_schema" ] && [ -n "$have_schema" ] && [ "$new_schema" -lt "$have_schema" ]; then
    die "Harbor $VERSION is too old for the data on this machine: a newer Harbor is installed. Nothing was changed. Run this command without HARBOR_VERSION to install the newest release."
  fi
}

[ "$(id -u)" -eq 0 ] || die "run as root:  curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | sudo bash"
command -v curl >/dev/null || die "curl is required (apt-get install -y curl)"
command -v tar  >/dev/null || die "tar is required"
command -v openssl >/dev/null || die "openssl is required to check the release signature (apt-get install -y openssl)"

say "Checking this machine"
. /etc/os-release 2>/dev/null || die "cannot read /etc/os-release"
FORCE="${HARBOR_FORCE:-0}"
SUPPORTED=0
case "${ID:-}" in
  ubuntu) [[ "${VERSION_ID:-}" == 24.04* || "${VERSION_ID:-}" == 26.04* ]] && SUPPORTED=1 ;;
  debian) [[ "${VERSION_ID:-}" == 12* || "${VERSION_ID:-}" == 13* ]] && SUPPORTED=1 ;;
esac
if [ "$SUPPORTED" != "1" ]; then
  # Another Ubuntu/Debian RELEASE is not a derivative: bootstrap refuses it even with --force (src/bootstrap/host.ts),
  # so HARBOR_FORCE must not be offered for it.
  case "${ID:-}" in
    ubuntu|debian) die "Harbor supports Ubuntu 24.04/26.04 LTS and Debian 12/13 (this is ${PRETTY_NAME:-unknown}). Install a supported release; HARBOR_FORCE=1 only covers Debian/Ubuntu derivatives." ;;
  esac
  case " ${ID_LIKE:-} " in
    *debian*|*ubuntu*)
      [ "$FORCE" = "1" ] || die "Harbor supports Ubuntu 24.04/26.04 LTS and Debian 12/13 (this is ${PRETTY_NAME:-unknown}). This distro is Debian/Ubuntu-based and will probably work: re-run with HARBOR_FORCE=1 (not a tested configuration; you keep the pieces)."
      warn "HARBOR_FORCE=1: ${PRETTY_NAME:-unknown} is not a tested configuration; proceeding anyway"
      ;;
    *) die "Harbor supports Ubuntu 24.04/26.04 LTS and Debian 12/13 (this is ${PRETTY_NAME:-unknown})" ;;
  esac
fi
[ "$(uname -m)" = "x86_64" ] || die "Harbor supports x86-64 machines (this is $(uname -m))"
[ -d /run/systemd/system ] || die "systemd is required (in a container or in Windows Subsystem for Linux, use a virtual machine instead)"
FREE_KB=$(df --output=avail -k / | tail -1)
[ "$FREE_KB" -ge 8000000 ] || die "at least 8 GB of free disk space is needed on / (have $((FREE_KB/1024/1024)) GB)"
MEM_KB=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
[ "$MEM_KB" -ge 1800000 ] || warn "less than 2 GB of memory; small apps only"
echo "    ${PRETTY_NAME}, x86-64, $((MEM_KB/1024/1024)) GB memory, $((FREE_KB/1024/1024)) GB free"

mkdir -p "$WORK"
rm -f "$WORK/SHA256SUMS" "$WORK/SHA256SUMS.sig" "$WORK/SHA256SUMS.sig.bin"
if [ -n "${HARBOR_ARCHIVE:-}" ]; then
  say "Using local archive $HARBOR_ARCHIVE"
  [ -f "$HARBOR_ARCHIVE" ] || die "$HARBOR_ARCHIVE not found"
  [ -f "$(dirname "$HARBOR_ARCHIVE")/SHA256SUMS" ] || die "SHA256SUMS must sit next to $HARBOR_ARCHIVE"
  ARCHIVE=$(basename "$HARBOR_ARCHIVE")
  VERSION=$(echo "$ARCHIVE" | sed -E 's/^harbor-([0-9.]+)-linux-x64\.tar\.gz$/\1/')
  [ "$VERSION" != "$ARCHIVE" ] || die "archive name must look like harbor-X.Y.Z-linux-x64.tar.gz"
  cp -f "$HARBOR_ARCHIVE" "$WORK/$ARCHIVE"; cp -f "$(dirname "$HARBOR_ARCHIVE")/SHA256SUMS" "$WORK/SHA256SUMS"
  if [ -f "$(dirname "$HARBOR_ARCHIVE")/SHA256SUMS.sig" ]; then cp -f "$(dirname "$HARBOR_ARCHIVE")/SHA256SUMS.sig" "$WORK/SHA256SUMS.sig"; fi
else
  if [ -n "${HARBOR_VERSION:-}" ]; then
    VERSION="$HARBOR_VERSION"
  else
    say "Finding the newest Harbor release"
    github_releases "$WORK/releases.json"
    VERSION=$(newest_version "$WORK/releases.json")
    [ -n "$VERSION" ] || die "no release found in $REPO"
  fi
  ARCHIVE="harbor-${VERSION}-linux-x64.tar.gz"
  BASE="https://github.com/$REPO/releases/download/v${VERSION}"
  echo "    Harbor $VERSION"
  say "Downloading $ARCHIVE"
  cd "$WORK"
  fetch "$BASE/$ARCHIVE" "$ARCHIVE" "Harbor $VERSION" --progress-bar
  fetch "$BASE/SHA256SUMS" SHA256SUMS "the checksums of Harbor $VERSION" -sS
  fetch_sig "$BASE/SHA256SUMS.sig" SHA256SUMS.sig
fi
cd "$WORK"
say "Verifying $ARCHIVE"
# The signature first: SHA256SUMS is only trusted once Harbor's release key vouches for its exact bytes.
check_release_sig "$WORK"
grep " $ARCHIVE\$" SHA256SUMS | sha256sum -c - >/dev/null || die "checksum mismatch for $ARCHIVE"
rm -rf "harbor-${VERSION}-linux-x64"
tar -xzf "$ARCHIVE"
echo "    $SIGNED, checksum OK, Harbor $VERSION"
refuse_schema_downgrade "$WORK/harbor-${VERSION}-linux-x64" /opt/harbor

LAN_FLAGS=$(lan_flags "$LAN" /etc/harbor/harbor.json "./harbor-${VERSION}-linux-x64/bin/harbor")
HOST_FLAGS=$(host_flags "$WANT_HOSTNAME" "$(hostname)" /etc/harbor/harbor.json /var/lib/harbor/harbor.db)
TOOL_FLAGS="--with-tailscale --with-public-proxy"
[ "${HARBOR_TOOLS:-0}" = "1" ] && TOOL_FLAGS="$TOOL_FLAGS --with-tools"
[ "$FORCE" = "1" ] && TOOL_FLAGS="$TOOL_FLAGS --force"

say "Installing Harbor $VERSION (Docker, mDNS, Tailscale, HTTPS proxy; a few minutes)"
export HARBOR_INSTALLER=1 # next steps then name this script's options
# shellcheck disable=SC2086
"./harbor-${VERSION}-linux-x64/bin/harbor" bootstrap --yes --install-docker --setup-in-browser $TOOL_FLAGS $LAN_FLAGS $HOST_FLAGS
