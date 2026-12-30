#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo "Usage: $0 <version> <deb-arch> <binary-path> <output-deb>" >&2
  exit 1
fi

VERSION="$1"
DEB_ARCH="$2"
BINARY_PATH="$3"
OUTPUT_DEB="$4"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

PKG_DIR="${WORK_DIR}/pish_${VERSION}_${DEB_ARCH}"
mkdir -p "${PKG_DIR}/DEBIAN" "${PKG_DIR}/usr/bin"
install -m 0755 "$BINARY_PATH" "${PKG_DIR}/usr/bin/pish"
if [[ -f LICENSE ]]; then
  install -Dm644 LICENSE "${PKG_DIR}/usr/share/doc/pish/copyright"
fi

INSTALLED_SIZE="$(du -sk "${PKG_DIR}/usr" | awk '{print $1}')"

cat > "${PKG_DIR}/DEBIAN/control" <<EOF
Package: pish
Version: ${VERSION}
Section: net
Priority: optional
Architecture: ${DEB_ARCH}
Installed-Size: ${INSTALLED_SIZE}
Maintainer: Joseph Abbey <https://github.com/josephabbey/rpi-connect-client/issues>
Depends: libc6
Recommends: chromium | chromium-browser | google-chrome-stable
Homepage: https://github.com/josephabbey/rpi-connect-client
Description: Terminal client for the Raspberry Pi Connect remote shell
 Connect directly to your Raspberry Pi devices from your terminal over WebRTC
 instead of using the web browser console.
EOF

mkdir -p "$(dirname "$OUTPUT_DEB")"
dpkg-deb --build --root-owner-group "$PKG_DIR" "$OUTPUT_DEB"
