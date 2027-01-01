# pish

A terminal client for the [Raspberry Pi Connect](https://connect.raspberrypi.com) remote shell.

Connect directly to your Raspberry Pi devices from your terminal over WebRTC instead of using the web browser console.

## Requirements

- A Chromium-based browser (Chromium, Google Chrome, Brave, or Microsoft Edge) for signing in with your Raspberry Pi ID
  - A graphical session is required for the initial sign-in (or whenever your Raspberry Pi ID session expires)
- [Bun](https://bun.sh) (only needed if running or building from source)

## Installation

Prebuilt standalone executables are published on [GitHub Releases](https://github.com/josephabbey/rpi-connect-client/releases) for Linux (`x64`, `arm64`), macOS (`x64`, `arm64`), and Windows (`x64`). Windows downloads are ZIP files containing `pish.exe` and the license; Unix downloads are `.tar.gz` archives.

### Standalone Script (Linux & macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/josephabbey/rpi-connect-client/main/scripts/install.sh | sh
```

You can customize the install with `PISH_VERSION` (e.g. `v0.1.0`) and `PISH_INSTALL_DIR` (defaults to `/usr/local/bin` when writable, otherwise `~/.local/bin`).

### npm

```bash
npm install -g rpi-connect-client
bun install -g rpi-connect-client
```

The npm package downloads and verifies the standalone executable matching your platform and architecture from GitHub Releases during `postinstall` (no Bun required).

### Windows / WinGet

The Windows x64 executable is published through the WinGet community repository. Install it with:

```powershell
winget install JosephAbbey.Pish
```

You can also download the standalone ZIP directly from GitHub Releases.

### Debian / Ubuntu (APT)

Add the GitHub Pages APT repository and install `pish`:

```bash
curl -fsSL https://josephabbey.github.io/rpi-connect-client/gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/pish.gpg
echo "deb [signed-by=/etc/apt/keyrings/pish.gpg] https://josephabbey.github.io/rpi-connect-client stable main" | sudo tee /etc/apt/sources.list.d/pish.list
sudo apt update && sudo apt install pish
```

Alternatively, download the `.deb` for `amd64` or `arm64` directly from [GitHub Releases](https://github.com/josephabbey/rpi-connect-client/releases) and install with `sudo dpkg -i pish_*.deb`.

### Arch Linux (AUR / yay)

```bash
yay -S pish-bin
```

### From Source

```bash
git clone https://github.com/josephabbey/rpi-connect-client.git
cd rpi-connect-client
bun install
bun run build                 # builds standalone executable at dist/pish
bun link rpi-connect-client   # optional: installs `pish` on your PATH
```

If you don't run `bun link`, replace `pish` in the examples below with `bun run start --` (or `bun run src/cli.ts`).

## Quick Start

```bash
# 1. Sign in with your Raspberry Pi ID (opens a browser window)
pish signin

# 2. List devices on your account
pish devices

# 3. Open a remote shell (by device name or ID)
pish raspberrypi
```

## Usage

```text
pish signin [--force] [--browser <path>]   Sign in with a Raspberry Pi ID
pish devices                               List devices on this account
pish <device> [--relay]                    Open a remote shell on a device
pish completions <bash|zsh|fish>           Print shell completion definitions
pish signout                               Remove the saved session and browser profile
pish --help                                Show help
pish --version                             Show the version
```

### Command Notes

- **`pish signin`** (aliases: `sign-in`, `login`)
  - Reuses your existing session if it is still valid for remote shell access, or silently refreshes it headlessly from the saved browser profile.
  - `--force` clears existing Connect cookies and forces a fresh manual sign-in in the browser.
  - `--browser <path>` selects a specific Chromium/Chrome executable.
- **`pish devices`** (alias: `ls`)
  - Prints a table with `NAME`, `STATUS`, `SHELL`, `VERSION`, and `ID`.
- **`pish completions <shell>`**
  - Prints completion definitions for Bash, Zsh, or Fish. Add the output to the shell's startup configuration, for example:
    - Bash: `source <(pish completions bash)`
    - Zsh: `source <(pish completions zsh)`
    - Oh My Zsh: `mkdir -p "$ZSH_CUSTOM/completions" && pish completions zsh > "$ZSH_CUSTOM/completions/_pish"`
    - Fish: `pish completions fish | source`
- **`pish <device>`**
  - Matches devices by ID (exact or case-insensitive) or by name (case-insensitive, with or without a `.local` suffix).
  - `--relay` forces WebRTC traffic through a TURN relay (`iceTransportPolicy: "relay"`).
  - Supports interactive TTYs (raw mode and live terminal resizing) as well as piped stdin.
- **`pish signout`** (aliases: `sign-out`, `logout`)
  - Deletes `session.json` and the local `browser-profile/` directory.

## Environment Variables

| Variable           | Description                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PISH_BROWSER`     | Chromium-based browser executable name or path for sign-in (falls back to `CHROME_BIN`, then auto-detection across `PATH`, standard install paths, and Playwright's cache) |
| `PISH_CONFIG_DIR`  | Directory for the saved session and browser profile (default: `$XDG_CONFIG_HOME/pish` or `~/.config/pish`)                                                                 |
| `PISH_CONNECT_URL` | Override the Raspberry Pi Connect base URL (default: `https://connect.raspberrypi.com`)                                                                                    |
| `PISH_DEBUG`       | When set, print full stack traces for unexpected errors                                                                                                                    |

## How It Works

1. **Authentication & session storage**: `pish signin` launches a Chromium window using a persistent profile in `<config-dir>/browser-profile/` and saves Connect cookies to `<config-dir>/session.json` (`0700` directory, `0600` file).
2. **Automatic renewal**: When a Connect session expires—or when opening a remote shell requires Raspberry Pi ID re-authentication—`pish` runs the OAuth/reauth round-trip headlessly against the saved browser profile. If the Raspberry Pi ID session itself has expired, run `pish signin`.
3. **WebRTC remote shell**: Using [`werift`](https://github.com/shinyoshiaki/werift), `pish` negotiates a peer connection via Connect's signalling endpoints, opens the `shell` and `resize` data channels, and keeps the session alive by polling `/devices/<id>.json` every 60 seconds.
4. **Login MOTD**: Because the Connect daemon launches the shell without PAM, `pish` briefly suppresses echo and reads `/run/motd.dynamic` and `/etc/motd` before handing the terminal over to you.

## Limitations

- `pish` interacts with the Raspberry Pi Connect web interface directly, so upstream HTML or endpoint changes may break it.
- Initial sign-in (and recovery from expired ID sessions, 2FA prompts, or Cloudflare checks) requires completing verification in a visible browser window.

## Development

```bash
bun test          # Run unit and integration tests
bun run typecheck # Run TypeScript type checking
bun run build     # Compile standalone executable to dist/pish
```

### Releasing

Tagging a commit with `vX.Y.Z` (matching `package.json` and `src/cli.ts`) triggers [`.github/workflows/release.yml`](.github/workflows/release.yml). It builds standalone executables for Linux, macOS, and Windows, publishes GitHub Release archives and checksums, publishes Debian packages and the APT repository via GitHub Pages artifacts, publishes npm, and submits a WinGet manifest pull request. The `publish-aur` job remains disabled with `if: false`. npm publishing uses trusted publishing; configure the npm Trusted Publisher for this repository, workflow file `.github/workflows/release.yml`, and environment `npm`. WinGet submission requires `WINGET_GITHUB_TOKEN` with permission to create pull requests in `microsoft/winget-pkgs`, available to the `winget` environment.

Optional repository secrets for automated publishing:

| Secret                       | Used by       | Description                                                |
| ---------------------------- | ------------- | ---------------------------------------------------------- |
| `APT_GPG_PRIVATE_KEY`        | `publish-apt` | Armored GPG private key for signing the APT `Release` file |
| `APT_GPG_PASSPHRASE`         | `publish-apt` | Passphrase for `APT_GPG_PRIVATE_KEY` (if encrypted)        |
| `WINGET_GITHUB_TOKEN`        | `publish-winget` | GitHub token for submitting WinGet manifest pull requests |
| `AUR_SSH_PRIVATE_KEY`        | `publish-aur` | SSH private key authorized to push to `aur.archlinux.org`  |
| `AUR_USERNAME` / `AUR_EMAIL` | `publish-aur` | Git author name and email for AUR commits                  |
| `AUR_PACKAGE_NAME`           | `publish-aur` | AUR package name (default: `pish-bin`)                     |

### Project Layout

- `src/cli.ts` — CLI argument parsing, command dispatch, and session refresh orchestration
- `src/auth.ts` — Browser discovery, interactive sign-in, and headless session renewal via `playwright-core`
- `src/connect.ts` — HTTP client for Raspberry Pi Connect (devices, reauth, ICE config, WebRTC signalling, keepalive)
- `src/rtc.ts` — WebRTC peer connection, `shell`/`resize` data channels, MOTD prelude, and keepalive timer
- `src/terminal.ts` — Local TTY raw mode, stdin/stdout bridging, and resize/signal handling
- `src/motd.ts` — Shell commands and marker helpers for fetching login MOTD files
- `src/html.ts` — HTML parsers for the devices table, CSRF tokens, ICE config, and auth/challenge pages
- `src/cookies.ts` — Cookie jar implementation with `Set-Cookie` parsing and persistence tracking
- `src/config.ts` — Config paths and atomic session file persistence
- `src/errors.ts` — Error types (`PishError`, `SessionExpiredError`, `ReauthRequiredError`, `CancelledError`)

## License

MIT License — see [`LICENSE`](LICENSE).
