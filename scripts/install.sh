#!/bin/sh
set -eu

REPO="${PISH_REPO:-josephabbey/rpi-connect-client}"
VERSION="${PISH_VERSION:-latest}"

fail() {
  printf 'pish installer: %s\n' "$1" >&2
  exit 1
}

detect_os() {
  case "$(uname -s)" in
    Linux) printf 'linux' ;;
    Darwin) printf 'darwin' ;;
    *) fail "unsupported operating system: $(uname -s)" ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64 | amd64) printf 'x64' ;;
    aarch64 | arm64) printf 'arm64' ;;
    *) fail "unsupported architecture: $(uname -m)" ;;
  esac
}

download() {
  url="$1"
  out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$out"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out" "$url"
  else
    fail "curl or wget is required to download pish"
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    fail "sha256sum or shasum is required to verify the download"
  fi
}

choose_install_dir() {
  if [ -n "${PISH_INSTALL_DIR:-}" ]; then
    printf '%s' "$PISH_INSTALL_DIR"
    return
  fi
  if [ -w /usr/local/bin ] || [ "$(id -u)" -eq 0 ]; then
    printf '/usr/local/bin'
  else
    printf '%s/.local/bin' "$HOME"
  fi
}

main() {
  os="$(detect_os)"
  arch="$(detect_arch)"
  asset="pish-${os}-${arch}.tar.gz"
  install_dir="$(choose_install_dir)"

  if [ -n "${PISH_DOWNLOAD_BASE_URL:-}" ]; then
    base_url="${PISH_DOWNLOAD_BASE_URL%/}"
  elif [ "$VERSION" = "latest" ]; then
    base_url="https://github.com/${REPO}/releases/latest/download"
  else
    case "$VERSION" in
      v*) tag="$VERSION" ;;
      *) tag="v${VERSION}" ;;
    esac
    base_url="https://github.com/${REPO}/releases/download/${tag}"
  fi

  command -v tar >/dev/null 2>&1 || fail "tar is required to extract pish"

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  printf 'Downloading %s...\n' "$asset"
  download "${base_url}/${asset}" "${tmp_dir}/${asset}"
  download "${base_url}/SHA256SUMS" "${tmp_dir}/SHA256SUMS"

  expected="$(awk -v name="$asset" '{ file=$2; sub(/^\*/, "", file); if (file == name) { print tolower($1); exit } }' "${tmp_dir}/SHA256SUMS")"
  [ -n "$expected" ] || fail "checksum for ${asset} not found in SHA256SUMS"

  actual="$(sha256_file "${tmp_dir}/${asset}" | tr '[:upper:]' '[:lower:]')"
  [ "$actual" = "$expected" ] || fail "SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})"

  mkdir -p "${tmp_dir}/extract"
  tar -xzf "${tmp_dir}/${asset}" -C "${tmp_dir}/extract"
  [ -f "${tmp_dir}/extract/pish" ] || fail "archive ${asset} did not contain pish"

  mkdir -p "$install_dir"
  if command -v install >/dev/null 2>&1; then
    install -m 0755 "${tmp_dir}/extract/pish" "${install_dir}/pish"
  else
    cp "${tmp_dir}/extract/pish" "${install_dir}/pish"
    chmod 0755 "${install_dir}/pish"
  fi

  printf 'Installed pish to %s/pish\n' "$install_dir"
  case ":${PATH}:" in
    *":${install_dir}:"*) ;;
    *)
      printf 'Note: %s is not in your PATH. Add it with:\n' "$install_dir"
      printf '  export PATH="%s:$PATH"\n' "$install_dir"
      ;;
  esac
}

main "$@"
